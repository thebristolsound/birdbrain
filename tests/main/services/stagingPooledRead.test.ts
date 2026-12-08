import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { open } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import {
  readPooledReport,
  uploadToStaging,
  type BoundedRead,
  type ReportFileHandle
} from '@main/services/staging'
import type { StagingFile } from '@shared/types'
import { MAX_REPORT_BYTES } from '../../../src/packages/tool-report/index'

// The pooled read of a tool report (#2419): which bytes the Staging Pool hands to the tool
// report reader. "A pooled file gets a preview" in
// docs/specs/2026-11-28-osint-tool-adapter-design.md is the design.

const FIXTURES = join(__dirname, '../../../src/packages/tool-report/tests/fixtures')
const SIZE_REFUSAL = {
  status: 'report',
  report: {
    ok: false,
    refusal: {
      kind: 'size-limit',
      message: 'The file is over the 33554432 bytes a tool report may be.'
    }
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// A handle over a file of `size` bytes that is not on disk: it reports `statSize`, and its
// reads write 'a' into the caller's buffer, so a test can make a file grow past its size
// check without allocating one. Every call is recorded.
function virtualHandle(statSize: number, size: number) {
  const reads: { bufferBytes: number; offset: number; length: number; bytesRead: number }[] = []
  const handle = {
    stat: vi.fn(async () => ({ size: statSize })),
    read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
      const bytesRead = Math.max(0, Math.min(length, size - position))
      buffer.fill(0x61, offset, offset + bytesRead)
      reads.push({ bufferBytes: buffer.length, offset, length, bytesRead })
      return { bytesRead }
    }),
    close: vi.fn(async () => {})
  }
  return { handle, reads }
}

describe('pooled read of a tool report (#2419)', () => {
  let tempDir: string
  let storageRoot: string
  let uploads: string
  let caseId: string

  async function pool(name: string, bytes: Buffer, intoCase = caseId): Promise<StagingFile> {
    const source = join(uploads, name)
    writeFileSync(source, bytes)
    const [row] = await uploadToStaging(intoCase, [source])
    return row
  }

  const fixture = (name: string): Buffer => readFileSync(join(FIXTURES, name))
  const pooledPath = (row: StagingFile): string => join(storageRoot, row.path)

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-pooled-read-'))
    storageRoot = join(tempDir, 'captures')
    uploads = join(tempDir, 'uploads')
    mkdirSync(uploads)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Pool' }).id
    ensureCaseDir(caseId)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // Known-answer test: the pinned digest is the one fixtures.test.ts in the package pins for
  // the bytes Maigret wrote, so a pooled read that changed a byte fails here.
  it('returns the bytes of an unchanged pooled report, with the pinned SHA-256', async () => {
    const row = await pool('report.json', fixture('maigret-0.6.7-ndjson.json'))

    const read = await readPooledReport(caseId, row.id)

    if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
    expect(sha256(read.bytes)).toBe(
      '08ab025ea4ab40308f512d7717c2fdb7ab67ee34d7ec0aa8ab633ab3aec3f1a7'
    )
  })

  it('refuses a file one byte of which changed since arrival, and returns no bytes', async () => {
    const row = await pool('report.json', fixture('maigret-0.6.7-ndjson.json'))
    const edited = readFileSync(pooledPath(row))
    edited[10] ^= 0x01
    writeFileSync(pooledPath(row), edited)

    expect(await readPooledReport(caseId, row.id)).toEqual({ status: 'refused', reason: 'changed' })
  })

  it('refuses a deleted file as missing, and an unknown or foreign row as not_found', async () => {
    const row = await pool('report.csv', fixture('sherlock-0.16.2.csv'))
    const other = createCase({ name: 'Other' }).id
    ensureCaseDir(other)
    const foreign = await pool('foreign.csv', fixture('sherlock-0.16.2.csv'), other)
    unlinkSync(pooledPath(row))

    expect(await readPooledReport(caseId, row.id)).toEqual({ status: 'refused', reason: 'missing' })
    expect(await readPooledReport(caseId, 'nope')).toEqual({
      status: 'refused',
      reason: 'not_found'
    })
    expect(await readPooledReport(caseId, foreign.id)).toEqual({
      status: 'refused',
      reason: 'not_found'
    })
  })

  it('throws an error from opening the file that is not a missing file', async () => {
    const row = await pool('report.csv', fixture('sherlock-0.16.2.csv'))
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })

    await expect(
      readPooledReport(caseId, row.id, { openReportFile: async () => Promise.reject(denied) })
    ).rejects.toBe(denied)
  })

  describe('the literal limit at the pool', () => {
    // Counts what the real bounded read does through the real file system.
    function countingOpen() {
      const counts = { opens: 0, reads: 0, bytesRead: 0 }
      const openReportFile = async (path: string): Promise<ReportFileHandle> => {
        counts.opens += 1
        const handle = await open(path, 'r')
        return {
          stat: () => handle.stat(),
          read: async (buffer, offset, length, position) => {
            counts.reads += 1
            const result = await handle.read(buffer, offset, length, position)
            counts.bytesRead += result.bytesRead
            return result
          },
          close: () => handle.close()
        }
      }
      return { counts, openReportFile }
    }

    it('is 33,554,432 bytes', () => {
      expect(MAX_REPORT_BYTES).toBe(33_554_432)
    })

    it('reads and hashes a pooled file of exactly 33,554,432 bytes', async () => {
      const bytes = Buffer.alloc(33_554_432, 0x61)
      const row = await pool('exact.bin', bytes)
      const { counts, openReportFile } = countingOpen()

      const read = await readPooledReport(caseId, row.id, { openReportFile })

      if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
      expect(read.bytes.length).toBe(33_554_432)
      expect(sha256(read.bytes)).toBe(sha256(bytes))
      expect(counts).toMatchObject({ opens: 1, bytesRead: 33_554_432 })
    })

    it('refuses a pooled file of 33,554,433 bytes with zero byte reads', async () => {
      const row = await pool('over.bin', Buffer.alloc(33_554_433, 0x61))
      const { counts, openReportFile } = countingOpen()

      expect(await readPooledReport(caseId, row.id, { openReportFile })).toEqual(SIZE_REFUSAL)
      expect(counts).toEqual({ opens: 1, reads: 0, bytesRead: 0 })
    })
  })

  // The real bounded operation, with only the file-handle layer beneath it injected.
  describe('the bounded read', () => {
    it('gives a handle whose size is over the limit zero byte reads, and closes it', async () => {
      const row = await pool('report.csv', fixture('sherlock-0.16.2.csv'))
      const { handle, reads } = virtualHandle(MAX_REPORT_BYTES + 1, MAX_REPORT_BYTES + 1)
      const openReportFile = vi.fn(async () => handle)

      expect(await readPooledReport(caseId, row.id, { openReportFile })).toEqual(SIZE_REFUSAL)
      expect(openReportFile).toHaveBeenCalledWith(pooledPath(row))
      expect(reads).toEqual([])
      expect(handle.close).toHaveBeenCalledTimes(1)
    })

    it('reads a file that grows after the size check no further than one byte past the limit', async () => {
      const row = await pool('report.csv', fixture('sherlock-0.16.2.csv'))
      // Small at the size check, then more than the limit by the time it is read.
      const { handle, reads } = virtualHandle(row.sizeBytes, MAX_REPORT_BYTES + 65_536)

      const read = await readPooledReport(caseId, row.id, { openReportFile: async () => handle })

      expect(read).toEqual(SIZE_REFUSAL)
      expect(reads.reduce((sum, { bytesRead }) => sum + bytesRead, 0)).toBe(MAX_REPORT_BYTES + 1)
      for (const { bufferBytes, offset, length } of reads) {
        expect(bufferBytes).toBeLessThanOrEqual(MAX_REPORT_BYTES + 1)
        expect(offset + length).toBeLessThanOrEqual(MAX_REPORT_BYTES + 1)
      }
      expect(handle.close).toHaveBeenCalledTimes(1)
    })

    it('stays on the handle it opened when the path is replaced after the open', async () => {
      const original = fixture('sherlock-0.16.2.csv')
      const row = await pool('report.csv', original)
      const replacement = join(uploads, 'replacement.csv')
      writeFileSync(replacement, fixture('sherlock-0.16.2-print-all.csv'))
      const handles: ReportFileHandle[] = []
      const readOn: ReportFileHandle[] = []
      const openReportFile = async (path: string): Promise<ReportFileHandle> => {
        const real = await open(path, 'r')
        const handle: ReportFileHandle = {
          stat: () => real.stat(),
          read: (buffer, offset, length, position) => {
            if (readOn.length === 0) renameSync(replacement, path)
            readOn.push(handle)
            return real.read(buffer, offset, length, position)
          },
          close: () => real.close()
        }
        handles.push(handle)
        return handle
      }

      const read = await readPooledReport(caseId, row.id, { openReportFile })

      if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
      expect(read.bytes.equals(original)).toBe(true)
      expect(readFileSync(pooledPath(row)).equals(original)).toBe(false)
      expect(handles).toHaveLength(1)
      expect(readOn.length).toBeGreaterThan(0)
      expect(readOn.every((used) => used === handles[0])).toBe(true)
    })
  })

  // A spy in place of the bounded operation: what the pooled read does with its answer.
  describe('routing through the bounded operation', () => {
    it('invokes the operation once and returns the very buffer it returned', async () => {
      const row = await pool('report.json', fixture('maigret-0.6.7-ndjson.json'))
      const bytes = readFileSync(pooledPath(row))
      const readBounded = vi.fn<BoundedRead>(async () => ({ status: 'read', bytes }))

      const read = await readPooledReport(caseId, row.id, { readBounded })

      expect(readBounded.mock.calls).toEqual([[pooledPath(row), MAX_REPORT_BYTES]])
      if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
      expect(read.bytes).toBe(bytes)
    })

    it('hashes the buffer the operation returned, not a second read of the file', async () => {
      const original = fixture('maigret-0.6.7-ndjson.json')
      const row = await pool('report.json', original)
      const unchanged = vi.fn<BoundedRead>(async () => ({ status: 'read', bytes: original }))
      writeFileSync(pooledPath(row), fixture('sherlock-0.16.2.csv'))

      const read = await readPooledReport(caseId, row.id, { readBounded: unchanged })

      if (read.status !== 'read') throw new Error(`expected bytes, got ${JSON.stringify(read)}`)
      expect(read.bytes).toBe(original)
      expect(unchanged).toHaveBeenCalledTimes(1)

      writeFileSync(pooledPath(row), original)
      const other = vi.fn<BoundedRead>(async () => ({
        status: 'read',
        bytes: fixture('sherlock-0.16.2.csv')
      }))
      expect(await readPooledReport(caseId, row.id, { readBounded: other })).toEqual({
        status: 'refused',
        reason: 'changed'
      })
      expect(other).toHaveBeenCalledTimes(1)
    })

    it("answers the operation's missing file and over-limit file without bytes", async () => {
      const row = await pool('report.json', fixture('maigret-0.6.7-ndjson.json'))

      expect(
        await readPooledReport(caseId, row.id, {
          readBounded: async () => ({ status: 'missing' })
        })
      ).toEqual({ status: 'refused', reason: 'missing' })
      expect(
        await readPooledReport(caseId, row.id, {
          readBounded: async () => ({ status: 'over-limit' })
        })
      ).toEqual(SIZE_REFUSAL)
    })
  })
})
